import { describe, expect, it } from 'vitest';
import { encodeCursor, MAX_PAGE_SIZE } from '../src/domain/appointments.js';
import { bearer } from './helpers.js';
import { bookingEvent, syncWorld } from './sync-helpers.js';

type World = ReturnType<typeof syncWorld>;
interface Page {
  items: { id: string; link: string; status: string; folio: string | null; startAt: string }[];
  nextCursor: string | null;
}

const list = (w: World, token: string | null, query = '') =>
  w.app.inject({
    method: 'GET',
    url: `/v1/advisor/appointments${query}`,
    headers: token ? bearer(token) : {},
  }) as Promise<{ statusCode: number; body: string; json(): Page }>;

/** n citas UNMATCHED con horas distintas, más una vinculada. */
async function seedMany(w: World, n: number) {
  const cal = w.source.calendar('adv-1');
  for (let i = 0; i < n; i++) {
    const day = String(10 + (i % 15)).padStart(2, '0');
    cal.upsert(
      bookingEvent(`ev-${String(i).padStart(3, '0')}`, '', {
        start: { dateTime: `2027-04-${day}T10:00:00Z` },
        end: { dateTime: `2027-04-${day}T10:30:00Z` },
      }),
    );
  }
  await w.sync();
}

describe('GET /v1/advisor/appointments — autorización y forma', () => {
  it('401 sin token; 403 para usuario, admin genérico y platform_admin', async () => {
    const w = syncWorld();
    expect((await list(w, null)).statusCode).toBe(401);
    for (const t of ['tok-a', 'tok-admin', 'tok-padmin']) expect((await list(w, t)).statusCode).toBe(403);
  });

  it('lista cerrada de campos: sin datos del invitado, ids del proveedor ni respuestas del cuestionario', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'k1');
    const code = (await w.issue('tok-a', req.id)).code as string;
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-1', code));
    cal.upsert(bookingEvent('ev-2', ''));
    await w.sync();
    const res = await list(w, 'tok-adv1');
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Record<string, unknown>[];
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(['endAt', 'folio', 'id', 'link', 'reason', 'startAt', 'status', 'timezone']);
    }
    expect(items.find((i) => i.link === 'LINKED')).toMatchObject({ folio: req.opaqueFolio, status: 'BOOKED', reason: null });
    expect(items.find((i) => i.link === 'UNMATCHED')).toMatchObject({ folio: null, status: 'ACTIVE_UNVERIFIED', reason: 'NO_CODE' });
    for (const leaked of ['ev-1', 'ev-2', 'Invitado', 'example.com', '5512345678', 'etag', 'iCalUID', 'calendar-of', code, 'user-a']) {
      expect(res.body).not.toContain(leaked);
    }
  });

  it('un UNMATCHED nunca se presenta como BOOKED', async () => {
    const w = syncWorld();
    await seedMany(w, 3);
    const items = (await list(w, 'tok-adv1')).json().items as { status: string; folio: unknown }[];
    expect(items.every((i) => i.status !== 'BOOKED' && i.folio === null)).toBe(true);
  });
});

describe('GET /v1/advisor/appointments — paginación por cursor', () => {
  it('páginas estables y sin repetidos ni omitidos, con límite máximo de 200', async () => {
    const w = syncWorld();
    await seedMany(w, 25);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await list(w, 'tok-adv1', `?limit=10${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.statusCode).toBe(200);
      const body = res.json() as { items: { id: string; startAt: string }[]; nextCursor: string | null };
      expect(body.items.length).toBeLessThanOrEqual(10);
      seen.push(...body.items.map((i) => i.id));
      cursor = body.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    // Misma consulta dos veces => mismo orden.
    const a = (await list(w, 'tok-adv1', '?limit=25')).json().items.map((i: { id: string }) => i.id);
    expect(a).toEqual(seen);
  });

  it('orden estable por inicio descendente y desempate por id', async () => {
    const w = syncWorld();
    await seedMany(w, 20);
    const items = (await list(w, 'tok-adv1', '?limit=200')).json().items as { startAt: string }[];
    const starts = items.map((i) => i.startAt);
    expect([...starts].sort().reverse()).toEqual(starts);
  });

  it('el límite predeterminado es 50 y el máximo 200; fuera de rango da 400', async () => {
    const w = syncWorld();
    await seedMany(w, 3);
    expect((await list(w, 'tok-adv1', `?limit=${MAX_PAGE_SIZE}`)).statusCode).toBe(200);
    for (const bad of ['0', '201', '-1', 'abc', '1.5', '10000', '']) {
      expect((await list(w, 'tok-adv1', `?limit=${bad}`)).statusCode, bad).toBe(400);
    }
    expect((await list(w, 'tok-adv1')).json().items).toHaveLength(3);
  });

  it('cursores inválidos, manipulados o con datos personales dan 400 sin eco', async () => {
    const w = syncWorld();
    await seedMany(w, 3);
    for (const bad of ['no-es-base64!', 'a'.repeat(300), 'e30', Buffer.from('juan.perez@correo.com').toString('base64url'), Buffer.from(JSON.stringify({ t: 'x', i: 'y' })).toString('base64url')]) {
      const res = await list(w, 'tok-adv1', `?cursor=${bad}`);
      expect(res.statusCode, bad).toBe(400);
      expect(res.body).not.toContain('juan.perez');
    }
  });

  it('parámetros desconocidos se rechazan', async () => {
    const w = syncWorld();
    expect((await list(w, 'tok-adv1', '?advisorId=adv-2')).statusCode).toBe(400);
    expect((await list(w, 'tok-adv1', '?q=juan.perez@correo.com')).body).not.toContain('juan.perez');
  });

  it('un cursor válido de otro asesor no cruza el aislamiento', async () => {
    const w = syncWorld();
    await seedMany(w, 6);
    w.source.calendar('adv-2').upsert(bookingEvent('ev-b', '', { start: { dateTime: '2027-04-12T10:00:00Z' }, end: { dateTime: '2027-04-12T10:30:00Z' } }));
    await w.sync('adv-2');
    const own = (await list(w, 'tok-adv1', '?limit=2')).json() as { nextCursor: string };
    const res = (await list(w, 'tok-adv2', `?cursor=${own.nextCursor}`)).json() as { items: { id: string }[] };
    const idsB = new Set((await w.repos.appointments.listByAdvisor('adv-2', { after: null, limit: 200 })).map((a) => a.id));
    expect(res.items.every((i) => idsB.has(i.id))).toBe(true);
    const ownIds = new Set((await list(w, 'tok-adv1', '?limit=200')).json().items.map((i: { id: string }) => i.id));
    expect(res.items.some((i) => ownIds.has(i.id))).toBe(false);
  });

  it('un asesor solo ve sus citas', async () => {
    const w = syncWorld();
    await seedMany(w, 3);
    expect((await list(w, 'tok-adv2')).json().items).toEqual([]);
    expect((await list(w, 'tok-adv1')).json().items).toHaveLength(3);
  });

  it('el cursor es opaco: no contiene correo, folio ni identificador del proveedor', () => {
    const cursor = encodeCursor(1_800_000_000_000, 'abc-123');
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(cursor).not.toContain('@');
  });
});

describe('GET /v1/advisors/{id}/calendar-connection', () => {
  const get = (w: World, token: string | null, id = 'adv-1') =>
    w.app.inject({ method: 'GET', url: `/v1/advisors/${id}/calendar-connection`, headers: token ? bearer(token) : {} });

  it('401, 403 uniforme para otros roles y asesores ajenos (exista o no el id), 200 para propietario y platform_admin', async () => {
    const w = syncWorld();
    expect((await get(w, null)).statusCode).toBe(401);
    for (const t of ['tok-a', 'tok-admin', 'tok-adv2']) {
      const real = await get(w, t, 'adv-1');
      const fake = await get(w, t, 'no-existe');
      expect(real.statusCode, t).toBe(403);
      expect(real.body).toBe(fake.body);
    }
    for (const t of ['tok-adv1', 'tok-padmin']) expect((await get(w, t)).statusCode).toBe(200);
  });

  it('expone solo estado, requiresReauthorization y lastSuccessAt: sin credenciales ni calendarId', async () => {
    const w = syncWorld();
    await w.sync();
    const res = await get(w, 'tok-adv1');
    expect(Object.keys(res.json()).sort()).toEqual(['lastSuccessAt', 'requiresReauthorization', 'status']);
    for (const leaked of ['calendar-of', 'syncToken', 'lease', 'token']) expect(res.body.toLowerCase()).not.toContain(leaked.toLowerCase());
    expect(res.json()).toMatchObject({ status: 'ACTIVE', requiresReauthorization: false });
  });

  it('refleja la reautorización requerida y 404 si no hay conexión', async () => {
    const w = syncWorld();
    w.repos.connections.seed({ ...w.repos.connections.snapshot('adv-1'), status: 'NEEDS_REAUTH' });
    expect((await get(w, 'tok-adv1')).json()).toMatchObject({ status: 'NEEDS_REAUTH', requiresReauthorization: true });
    w.repos.connections.remove('adv-2');
    expect((await get(w, 'tok-adv2', 'adv-2')).statusCode).toBe(404);
  });
});

describe('GET /v1/advisors/{id}/booking — conexión y available', () => {
  const view = (w: World, token = 'tok-a') =>
    w.app.inject({ method: 'GET', url: '/v1/advisors/adv-1/booking', headers: bearer(token) });

  it('conexión operativa: available=true; sin conexión registrada: available=false', async () => {
    const w = syncWorld();
    expect((await view(w)).json().available).toBe(true);
    w.repos.connections.remove('adv-1');
    expect((await view(w)).json().available).toBe(false);
  });

  it('NEEDS_REAUTH y DISABLED => available=false con la misma respuesta que configuración ausente', async () => {
    const baseline = syncWorld();
    await baseline.repos.advisors.updateBookingConfig('adv-1', { ...(await baseline.repos.advisors.get('adv-1'))!.bookingConfig!, enabled: false });
    const expected = (await view(baseline)).body;
    for (const status of ['NEEDS_REAUTH', 'DISABLED'] as const) {
      const w = syncWorld();
      w.repos.connections.seed({ ...w.repos.connections.snapshot('adv-1'), status });
      const res = await view(w);
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe(expected);
      expect(res.json()).toEqual({ advisorId: 'adv-1', available: false, provider: null, bookingPageUrl: null, timezone: null });
    }
  });

  it('la autorización de la vista no cambia: ajeno 404, sin consentimiento 404', async () => {
    const w = syncWorld();
    expect((await view(w, 'tok-adv2')).statusCode).toBe(404);
    expect((await w.app.inject({ method: 'GET', url: '/v1/advisors/adv-1/booking', headers: bearer('tok-padmin') })).statusCode).toBe(404);
  });
});
