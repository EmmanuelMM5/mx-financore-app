import { describe, expect, it } from 'vitest';
import type { SyncReport } from '../src/domain/calendar-sync.js';
import { extractBookingCode, projectEvent } from '../src/providers/calendar-sync.js';
import { bookingEvent, syncWorld } from './sync-helpers.js';

type World = ReturnType<typeof syncWorld>;

/** Solicitud abierta de user-a con adv-1 y su código emitido por la API. */
async function ready(w: World, key = 'k1') {
  const req = await w.request('user-a', 'adv-1', key);
  const { code } = await w.issue('tok-a', req.id);
  return { req, code: code as string };
}

const appointments = (w: World, advisorId = 'adv-1') => w.repos.appointments.listByAdvisor(advisorId, { after: null, limit: 200 });
const statusOf = async (w: World, id: string) => (await w.repos.requests.get(id))?.status;

describe('extractor de código (frontera con el proveedor)', () => {
  const CODE = '5N2PFTANTMTY1V1M1G99WZWG7D';
  it('formato observado: <br><b>Etiqueta</b>, VALOR', () => {
    expect(extractBookingCode(`<b>Programada por</b> X<br><b>Código de reserva</b>, ${CODE}`)).toEqual({ kind: 'VALUE', value: CODE });
  });
  it('acepta el código agrupado con guiones y minúsculas', () => {
    expect(extractBookingCode(`<b>Código de reserva</b>, ${CODE.slice(0, 4)}-${CODE.slice(4).toLowerCase()}`).kind).toBe('VALUE');
  });
  it('sin etiqueta => ABSENT; etiqueta vacía => EMPTY; basura => MALFORMED; repetida => AMBIGUOUS', () => {
    expect(extractBookingCode(undefined)).toEqual({ kind: 'ABSENT' });
    expect(extractBookingCode('Reunión personal')).toEqual({ kind: 'ABSENT' });
    expect(extractBookingCode('<b>Código de reserva</b>, ')).toEqual({ kind: 'EMPTY' });
    expect(extractBookingCode('<b>Código de reserva</b>, hola')).toEqual({ kind: 'MALFORMED' });
    expect(extractBookingCode(`Código de reserva ${CODE}<br>Código de reserva ${CODE}`)).toEqual({ kind: 'AMBIGUOUS' });
  });
  it('no toma un código que aparece fuera del campo etiquetado', () => {
    expect(extractBookingCode(`Notas: ${CODE}`)).toEqual({ kind: 'ABSENT' });
  });
  it('la proyección descarta descripción, título, asistentes, organizador y ubicación', () => {
    const projected = JSON.stringify(projectEvent(bookingEvent('e1', CODE)));
    for (const leaked of ['Invitado', 'example.com', '5512345678', 'Cita con cliente', 'Calle Ficticia', 'Programada']) {
      expect(projected).not.toContain(leaked);
    }
  });
  it('un evento de día completo o sin id no produce proyección útil', () => {
    expect(projectEvent({ status: 'confirmed' })).toBeNull();
    expect(projectEvent({ id: 'x', status: 'raro' })).toBeNull();
    expect(projectEvent(bookingEvent('x', CODE, { start: { date: '2027-03-10' }, end: { date: '2027-03-11' } }))?.start).toBeNull();
  });
});

describe('correlación: solo una confirmación verificable produce BOOKED', () => {
  it('código válido => LINKED, BOOKED, solicitud APPOINTMENT_SCHEDULED y token LINKED', async () => {
    const w = syncWorld();
    const { req, code } = await ready(w);
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', code));
    expect(await w.sync()).toBe('COMPLETED');
    const [appt] = await appointments(w);
    expect(appt).toMatchObject({ link: 'LINKED', bookingStatus: 'BOOKED', requestId: req.id });
    expect(await statusOf(w, req.id)).toBe('APPOINTMENT_SCHEDULED');
    expect(w.repos.bookingTokens.all()[0]?.status).toBe('LINKED');
  });

  it('campo vacío => UNMATCHED(NO_CODE); sin etiqueta => no se guarda nada', async () => {
    const w = syncWorld();
    await ready(w);
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-empty', ''));
    cal.upsert(bookingEvent('ev-personal', null, { description: 'Comida con mi familia' }));
    await w.sync();
    const all = await appointments(w);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ link: 'UNMATCHED', reason: 'NO_CODE', providerStatus: 'ACTIVE' });
  });

  it('código desconocido, mal formado, de otro asesor, revocado o caducado => UNMATCHED sin BOOKED ni requestId', async () => {
    const w = syncWorld();
    const { code: own } = await ready(w);
    const reqB = await w.request('user-b', 'adv-2', 'kb');
    const codeB = (await w.issue('tok-b', reqB.id)).code as string;
    const reqOld = await w.request('user-b', 'adv-1', 'ko');
    const oldCode = (await w.issue('tok-b', reqOld.id)).code as string;
    await w.issue('tok-b', reqOld.id); // reemisión: oldCode queda revocado

    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-unknown', '7ZZZZZZZZZZZZZZZZZZZZZZZZZ'));
    cal.upsert(bookingEvent('ev-bad', 'esto-no-es-un-codigo'));
    cal.upsert(bookingEvent('ev-other-advisor', codeB)); // token válido, pero de adv-2
    cal.upsert(bookingEvent('ev-revoked', oldCode));
    cal.upsert(bookingEvent('ev-expired', own, { created: '2027-03-05T12:00:00.000Z' })); // creado tras caducar (72 h)
    await w.sync();
    const all = await appointments(w);
    expect(all).toHaveLength(5);
    for (const a of all) {
      expect(a.link).toBe('UNMATCHED');
      expect(JSON.stringify(a)).not.toContain('requestId');
      expect(JSON.stringify(a)).not.toContain('"bookingStatus"');
      expect((a as { reason: string }).reason).toBe('CODE_NOT_RECOGNIZED');
    }
    expect(await statusOf(w, 'req-kb')).toBe('REQUESTED');
  });

  it('el motivo no distingue un código de otro asesor de uno inexistente', async () => {
    const w = syncWorld();
    const reqB = await w.request('user-b', 'adv-2', 'kb');
    const codeB = (await w.issue('tok-b', reqB.id)).code as string;
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-foreign', codeB));
    cal.upsert(bookingEvent('ev-missing', '7ZZZZZZZZZZZZZZZZZZZZZZZZZ'));
    await w.sync();
    const reasons = (await appointments(w)).map((a) => JSON.stringify({ ...a, id: 0, providerBookingId: 0, providerEtag: 0 }));
    expect(new Set(reasons).size).toBe(1);
  });

  it('sin consentimiento vigente => UNMATCHED, sin datos ni BOOKED', async () => {
    const w = syncWorld();
    const { req, code } = await ready(w);
    // Se revoca el consentimiento sin pasar por la API para aislar la regla de la sincronización.
    await w.repos.consents.revoke('consent-user-a-adv-1', 'user-a', w.now);
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', code));
    await w.sync();
    expect((await appointments(w))[0]).toMatchObject({ link: 'UNMATCHED', reason: 'CODE_NOT_RECOGNIZED' });
    expect(await statusOf(w, req.id)).toBe('REQUESTED');
  });

  it('revocar el consentimiento revoca también el código ya vinculado, pero la cita vinculada permanece', async () => {
    const w = syncWorld();
    const { req, code } = await ready(w);
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', code));
    await w.sync();
    expect(w.repos.bookingTokens.all().find((t) => t.requestId === req.id)?.status).toBe('LINKED');
    const res = await w.app.inject({ method: 'POST', url: '/v1/consents/consent-user-a-adv-1/revoke', headers: { authorization: 'Bearer tok-a' } });
    expect(res.statusCode).toBe(200);
    expect(w.repos.bookingTokens.all().find((t) => t.requestId === req.id)).toMatchObject({ status: 'REVOKED', revokedReason: 'CONSENT_REVOKED' });
    // La revocación impide vinculaciones nuevas; nunca cancela ni modifica una cita ya vinculada.
    expect((await appointments(w))[0]).toMatchObject({ link: 'LINKED', bookingStatus: 'BOOKED' });
    expect(await statusOf(w, req.id)).toBe('APPOINTMENT_SCHEDULED');
  });
  it('revocar el consentimiento revoca el código aún sin vincular con motivo CONSENT_REVOKED', async () => {
    const w = syncWorld();
    await ready(w); // emite un código que todavía no se usó
    const before = w.repos.bookingTokens.all();
    expect(before).toHaveLength(1);
    expect(before[0]?.status).toBe('ACTIVE');
    const res = await w.app.inject({ method: 'POST', url: '/v1/consents/consent-user-a-adv-1/revoke', headers: { authorization: 'Bearer tok-a' } });
    expect(res.statusCode).toBe(200);
    expect(w.repos.bookingTokens.all()[0]).toMatchObject({ status: 'REVOKED', revokedReason: 'CONSENT_REVOKED' });
  });

  it('la búsqueda por hash está acotada al asesor: el hash de un asesor no se encuentra con el id de otro', async () => {
    const w = syncWorld();
    await ready(w);
    const token = w.repos.bookingTokens.all()[0]!;
    expect(await w.repos.bookingTokens.findByHash('adv-1', token.hash)).toBeDefined();
    expect(await w.repos.bookingTokens.findByHash('adv-2', token.hash)).toBeUndefined();
  });
  it('segunda reserva con el mismo código para la misma solicitud => DUPLICATE_ACTIVE', async () => {
    const w = syncWorld();
    const { req, code } = await ready(w);
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-1', code));
    await w.sync();
    cal.upsert(bookingEvent('ev-2', code, { start: { dateTime: '2027-03-11T16:00:00-06:00', timeZone: 'America/Mexico_City' }, end: { dateTime: '2027-03-11T16:30:00-06:00' } }));
    await w.sync();
    const all = await appointments(w);
    expect(all.filter((a) => a.link === 'LINKED')).toHaveLength(1);
    expect(all.find((a) => a.providerBookingId === 'ev-2')).toMatchObject({ link: 'UNMATCHED', reason: 'DUPLICATE_ACTIVE' });
    expect(await statusOf(w, req.id)).toBe('APPOINTMENT_SCHEDULED');
  });

  it('dos eventos en el mismo lote con el mismo código: solo uno vincula', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-1', code));
    cal.upsert(bookingEvent('ev-2', code));
    await w.sync();
    const all = await appointments(w);
    expect(all.filter((a) => a.link === 'LINKED')).toHaveLength(1);
    expect(all.filter((a) => a.link === 'UNMATCHED')).toHaveLength(1);
  });

  it('caducidad con event.created: reservar dentro de la vigencia vincula aunque se procese tarde', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    // Creado 71 h después de la emisión; el reloj de procesamiento no interviene.
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', code, { created: '2027-03-04T11:00:00.000Z' }));
    await w.sync();
    expect((await appointments(w))[0]?.link).toBe('LINKED');
  });

  it('sin created confiable: PENDING_VALIDATION, sin BOOKED, y no se sustituye por updated', async () => {
    const w = syncWorld();
    const { req, code } = await ready(w);
    const raw = bookingEvent('ev-1', code);
    delete raw.created;
    w.source.calendar('adv-1').upsert(raw);
    await w.sync();
    const [appt] = await appointments(w);
    expect(appt).toMatchObject({ link: 'PENDING_VALIDATION', reason: 'CREATED_MISSING' });
    expect(await statusOf(w, req.id)).toBe('REQUESTED');
    expect(w.repos.bookingTokens.all()[0]?.status).toBe('ACTIVE');
  });

  it('un evento creado antes de la emisión del código no vincula', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', code, { created: '2027-02-20T00:00:00.000Z' }));
    await w.sync();
    expect((await appointments(w))[0]?.link).toBe('UNMATCHED');
  });

  it('un UNMATCHED no se promueve aunque llegue una versión nueva con código válido', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-1', ''));
    await w.sync();
    cal.upsert(bookingEvent('ev-1', code, { updated: '2027-03-01T13:00:00.000Z', etag: '"v2"' }));
    await w.sync();
    expect((await appointments(w))[0]).toMatchObject({ link: 'UNMATCHED', reason: 'NO_CODE' });
  });

  it('sin clave HMAC el ciclo no se ejecuta ni vincula nada', async () => {
    const w = syncWorld({ hmacKey: null });
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', '7ZZZZZZZZZZZZZZZZZZZZZZZZZ'));
    expect(await w.sync()).toBe('SKIPPED');
    expect(await appointments(w)).toHaveLength(0);
  });
});

describe('cancelaciones y reprogramación', () => {
  async function linked(w: World, key = 'k1') {
    const { req, code } = await ready(w, key);
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent(`ev-${key}`, code));
    await w.sync();
    return { req, code, cal, evId: `ev-${key}` };
  }

  it('cancelar conserva el historial y devuelve la solicitud a REQUESTED', async () => {
    const w = syncWorld();
    const { req, cal, evId } = await linked(w);
    cal.cancel(evId, '2027-03-02T10:00:00.000Z');
    await w.sync();
    const all = await appointments(w);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ link: 'LINKED', bookingStatus: 'CANCELLED' });
    expect(await statusOf(w, req.id)).toBe('REQUESTED');
  });

  it('la cancelación solo trae el id y se resuelve por id, no por código ni folio', async () => {
    const w = syncWorld();
    const { cal, evId } = await linked(w);
    cal.cancel(evId); // sin updated ni descripción
    await w.sync();
    expect((await appointments(w))[0]).toMatchObject({ bookingStatus: 'CANCELLED' });
  });

  it('con otra reserva activa para la misma solicitud, no vuelve a REQUESTED', async () => {
    const w = syncWorld();
    const { req, evId, cal } = await linked(w);
    const first = (await appointments(w))[0] as import('../src/domain/types.js').LinkedAppointment;
    // Estado alcanzable con FA-09: la cita original ya figura cancelada y otra la reemplazó antes
    // de que llegue la cancelación al ciclo.
    await w.repos.appointments.save({ ...first, bookingStatus: 'CANCELLED', version: 2 }, 1);
    expect(
      await w.repos.appointments.save({ ...first, id: 'reemplazo', providerBookingId: 'ev-reemplazo', version: 1 }, null),
    ).toBe('saved');
    cal.cancel(evId, '2027-03-02T10:00:00.000Z');
    await w.sync();
    expect(await w.repos.appointments.findActiveLinkedByRequest(req.id)).toBeDefined();
    expect(await statusOf(w, req.id)).toBe('APPOINTMENT_SCHEDULED');
  });
  it('una solicitud en ASSESSMENT_IN_PROGRESS o CLOSED no cambia al cancelar', async () => {
    for (const state of ['ASSESSMENT_IN_PROGRESS', 'CLOSED'] as const) {
      const w = syncWorld();
      const { req, cal, evId } = await linked(w);
      await w.repos.requests.transition(req.id, ['APPOINTMENT_SCHEDULED'], state);
      cal.cancel(evId, '2027-03-02T10:00:00.000Z');
      await w.sync();
      expect(await statusOf(w, req.id)).toBe(state);
    }
  });

  it('cancelación repetida, o un evento más viejo después de cancelar, no revierte', async () => {
    const w = syncWorld();
    const { req, cal, evId, code } = await linked(w);
    cal.cancel(evId, '2027-03-02T10:00:00.000Z');
    await w.sync();
    const before = JSON.stringify(await appointments(w));
    cal.cancel(evId, '2027-03-02T10:00:00.000Z');
    cal.upsert(bookingEvent(evId, code, { updated: '2027-03-01T12:00:11.000Z' })); // versión vieja, confirmada
    await w.sync();
    expect(JSON.stringify(await appointments(w))).toBe(before);
    expect(await statusOf(w, req.id)).toBe('REQUESTED');
  });

  it('cancelar un evento desconocido no deja rastro', async () => {
    const w = syncWorld();
    w.source.calendar('adv-1').cancel('ev-desconocido', '2027-03-02T10:00:00.000Z');
    await w.sync();
    expect(await appointments(w)).toHaveLength(0);
  });

  it('cancelar un UNMATCHED solo cambia su estado en el proveedor', async () => {
    const w = syncWorld();
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-u', ''));
    await w.sync();
    cal.cancel('ev-u', '2027-03-02T10:00:00.000Z');
    await w.sync();
    expect((await appointments(w))[0]).toMatchObject({ link: 'UNMATCHED', providerStatus: 'CANCELLED' });
  });

  it('un cambio de horas del mismo id actualiza, sube la versión y sigue BOOKED', async () => {
    const w = syncWorld();
    const { cal, evId, code } = await linked(w);
    cal.upsert(
      bookingEvent(evId, code, {
        updated: '2027-03-02T09:00:00.000Z',
        etag: '"v2"',
        start: { dateTime: '2027-03-12T10:00:00-06:00', timeZone: 'America/Mexico_City' },
        end: { dateTime: '2027-03-12T10:30:00-06:00' },
      }),
    );
    await w.sync();
    const [appt] = await appointments(w);
    expect(appt).toMatchObject({ bookingStatus: 'BOOKED', version: 2 });
    expect(appt?.startAtUTC.toISOString()).toBe('2027-03-12T16:00:00.000Z');
  });

  it('la caducidad nunca cancela una cita ya vinculada', async () => {
    const w = syncWorld();
    await linked(w);
    const late = { ...w.deps, clock: { now: () => new Date('2027-06-01T00:00:00Z') } };
    await w.sync('adv-1', late);
    expect((await appointments(w))[0]).toMatchObject({ link: 'LINKED', bookingStatus: 'BOOKED' });
  });
});

describe('idempotencia y concurrencia', () => {
  it('repetir el mismo lote o procesarlo en otro orden deja el mismo estado', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-1', code));
    cal.upsert(bookingEvent('ev-2', ''));
    await w.sync();
    const first = JSON.stringify(await appointments(w));
    // Fuerza una sincronización completa repetida: mismos eventos, mismo resultado.
    await w.repos.connections.seed({ ...w.repos.connections.snapshot('adv-1'), needsFullSync: true });
    await w.sync();
    expect(JSON.stringify(await appointments(w))).toBe(first);
  });

  it('dos ciclos concurrentes sobre la misma conexión: uno solo trabaja, el otro BUSY', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', code));
    const [a, b] = await Promise.all([w.sync(), w.sync()]);
    expect([a, b].sort()).toEqual(['BUSY', 'COMPLETED']);
    expect(await appointments(w)).toHaveLength(1);
  });

  it('un arrendamiento vencido se puede tomar y el ciclo desplazado no puede confirmar', async () => {
    const w = syncWorld();
    const repo = w.repos.connections;
    const t0 = new Date('2027-03-01T12:00:00Z');
    const old = await repo.acquireLease('adv-1', 'viejo', t0, new Date(t0.getTime() + 1000));
    expect(old?.lease.generation).toBe(1);
    expect(await repo.acquireLease('adv-1', 'otro', new Date(t0.getTime() + 500), new Date(t0.getTime() + 5000))).toBeUndefined();
    const taken = await repo.acquireLease('adv-1', 'nuevo', new Date(t0.getTime() + 2000), new Date(t0.getTime() + 9000));
    expect(taken?.lease.generation).toBe(2);
    expect(await repo.commit('adv-1', { owner: 'viejo', generation: 1 }, { syncToken: 'robado' })).toBe(false);
    expect(await repo.commit('adv-1', { owner: 'nuevo', generation: 2 }, { syncToken: 'bueno' })).toBe(true);
    expect(repo.snapshot('adv-1').syncToken).toBe('bueno');
  });

  it('dos solicitudes simultáneas de vincular la misma solicitud: solo una gana', async () => {
    const w = syncWorld();
    const { req, code } = await ready(w);
    const mkToken = (id: string, hash: string) => ({
      id,
      requestId: req.id,
      userId: 'user-a',
      advisorId: 'adv-1',
      hash,
      keyId: 'k1',
      status: 'ACTIVE' as const,
      revokedReason: null,
      issuedAt: new Date('2027-03-01T12:00:00Z'),
      expiresAt: new Date('2027-03-04T12:00:00Z'),
      linkedAt: null,
    });
    await w.repos.bookingTokens.issue(mkToken('t1', 'hash-t1'));
    await w.repos.bookingTokens.issue(mkToken('t2', 'hash-t2'));
    const base = {
      advisorId: 'adv-1',
      provider: 'GOOGLE_CALENDAR' as const,
      providerUpdated: null,
      providerEtag: null,
      startAtUTC: new Date('2027-03-10T22:00:00Z'),
      endAtUTC: new Date('2027-03-10T22:30:00Z'),
      timezone: 'UTC',
      version: 1,
      link: 'LINKED' as const,
      requestId: req.id,
      tokenId: 't1',
      bookingStatus: 'BOOKED' as const,
      confirmationStatus: 'PENDING' as const,
      welcomeStatus: 'PENDING' as const,
    };
    void code;
    const results = await Promise.all([
      w.repos.appointments.save({ ...base, id: 'a1', providerBookingId: 'p1' }, null),
      w.repos.appointments.save({ ...base, id: 'a2', providerBookingId: 'p2', tokenId: 't2' }, null),
    ]);
    expect(results.sort()).toEqual(['duplicate-active', 'saved']);
  });

  it('la misma pareja (asesor, proveedor, id) no se duplica y la versión obsoleta da conflicto', async () => {
    const w = syncWorld();
    const base = {
      id: 'a1',
      advisorId: 'adv-1',
      provider: 'GOOGLE_CALENDAR' as const,
      providerBookingId: 'p1',
      providerUpdated: null,
      providerEtag: null,
      startAtUTC: new Date('2027-03-10T22:00:00Z'),
      endAtUTC: new Date('2027-03-10T22:30:00Z'),
      timezone: 'UTC',
      version: 1,
      link: 'UNMATCHED' as const,
      reason: 'NO_CODE' as const,
      providerStatus: 'ACTIVE' as const,
    };
    expect(await w.repos.appointments.save(base, null)).toBe('saved');
    expect(await w.repos.appointments.save({ ...base, id: 'a2' }, null)).toBe('conflict');
    expect(await w.repos.appointments.save({ ...base, version: 3 }, 2)).toBe('conflict');
    expect(await w.repos.appointments.save({ ...base, version: 2 }, 1)).toBe('saved');
  });
});

describe('interrupciones, paginación y 410', () => {
  async function many(w: World, n: number) {
    const cal = w.source.calendar('adv-1');
    for (let i = 0; i < n; i++) cal.upsert(bookingEvent(`ev-${i}`, ''));
    return cal;
  }

  it('paginación: el token solo se guarda al final de todas las páginas', async () => {
    const w = syncWorld();
    w.source.pageSize = 2;
    await many(w, 5);
    expect(await w.sync()).toBe('COMPLETED');
    expect(await appointments(w)).toHaveLength(5);
    expect(w.repos.connections.snapshot('adv-1').syncToken).toMatch(/^s\d+$/);
  });

  it('fallo en la página 2 de 3: el token no avanza y el reintento termina sin duplicados', async () => {
    const w = syncWorld();
    w.source.pageSize = 2;
    await many(w, 5);
    w.source.failOnCall(2, 'TRANSIENT');
    expect(await w.sync()).toBe('TRANSIENT');
    expect(w.repos.connections.snapshot('adv-1').syncToken).toBeNull();
    expect(w.repos.connections.snapshot('adv-1').consecutiveFailures).toBe(1);
    expect(await w.sync()).toBe('COMPLETED');
    expect(await appointments(w)).toHaveLength(5);
    expect(w.repos.connections.snapshot('adv-1').consecutiveFailures).toBe(0);
  });

  it('error de persistencia a mitad del lote: aborta sin avanzar el token y se recupera', async () => {
    const w = syncWorld();
    await many(w, 4);
    const real = w.repos.appointments.save.bind(w.repos.appointments);
    let calls = 0;
    w.repos.appointments.save = async (...args) => {
      if (++calls === 3) throw new Error('disco lleno con datos sensibles juan.perez@correo.com');
      return real(...args);
    };
    expect(await w.sync()).toBe('FAILED');
    expect(w.repos.connections.snapshot('adv-1').syncToken).toBeNull();
    expect(w.repos.connections.snapshot('adv-1').lease).toBeNull();
    w.repos.appointments.save = real;
    expect(await w.sync()).toBe('COMPLETED');
    expect(await appointments(w)).toHaveLength(4);
  });

  it('interrupción tras procesar todo pero antes de guardar el token: el reintento es idempotente', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', code));
    const real = w.repos.connections.commit.bind(w.repos.connections);
    let armed = true;
    w.repos.connections.commit = async (id, owner, patch) => {
      if (armed && patch.syncToken) {
        armed = false;
        throw new Error('caída antes de guardar el token');
      }
      return real(id, owner, patch);
    };
    expect(await w.sync()).toBe('FAILED');
    expect(w.repos.connections.snapshot('adv-1').syncToken).toBeNull();
    expect(await w.sync()).toBe('COMPLETED');
    expect((await appointments(w)).filter((a) => a.link === 'LINKED')).toHaveLength(1);
  });

  it('interrupción entre guardar la cita y aplicar sus efectos: el reintento los completa', async () => {
    const w = syncWorld();
    const { req, code } = await ready(w);
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', code));
    const real = w.repos.requests.transition.bind(w.repos.requests);
    w.repos.requests.transition = async () => {
      throw new Error('caída');
    };
    expect(await w.sync()).toBe('FAILED');
    expect(await statusOf(w, req.id)).toBe('REQUESTED'); // cita guardada, efecto pendiente
    w.repos.requests.transition = real;
    expect(await w.sync()).toBe('COMPLETED');
    expect(await statusOf(w, req.id)).toBe('APPOINTMENT_SCHEDULED');
    expect(w.repos.bookingTokens.all()[0]?.status).toBe('LINKED');
  });

  it('410 en el primer intento: descarta el token, hace sincronización completa y se recupera', async () => {
    const w = syncWorld();
    const cal = await many(w, 2);
    await w.sync();
    cal.upsert(bookingEvent('ev-nuevo', ''));
    cal.expireSyncTokens();
    expect(await w.sync()).toBe('COMPLETED');
    expect(await appointments(w)).toHaveLength(3);
    expect(w.reports.at(-1)).toMatchObject({ goneRecovered: true, fullSync: true });
  });

  it('410 durante la paginación: se reinicia desde cero sin duplicar', async () => {
    const w = syncWorld();
    w.source.pageSize = 2;
    const cal = await many(w, 5);
    await w.sync();
    cal.upsert(bookingEvent('ev-extra', ''));
    w.source.failOnCall(w.source.calls + 2, 'GONE'); // la segunda página del incremental da 410
    expect(await w.sync()).toBe('COMPLETED');
    expect(await appointments(w)).toHaveLength(6);
  });

  it('410 con una cancelación perdida: se concilia consultando el evento, nunca por ausencia', async () => {
    const w = syncWorld();
    const { req, code } = await ready(w);
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-1', code, { start: { dateTime: '2027-03-20T16:00:00-06:00' }, end: { dateTime: '2027-03-20T16:30:00-06:00' } }));
    await w.sync();
    cal.cancel('ev-1', '2027-03-02T10:00:00.000Z'); // se pierde durante el hueco
    cal.expireSyncTokens();
    expect(await w.sync()).toBe('COMPLETED');
    expect((await appointments(w))[0]).toMatchObject({ bookingStatus: 'CANCELLED' });
    expect(await statusOf(w, req.id)).toBe('REQUESTED');
    expect(w.source.getEventCalls).toBe(1);
  });

  it('410 con evento borrado definitivamente: getEvent confirma que no existe y se cancela', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-1', code, { start: { dateTime: '2027-03-20T16:00:00-06:00' }, end: { dateTime: '2027-03-20T16:30:00-06:00' } }));
    await w.sync();
    cal.remove('ev-1');
    cal.expireSyncTokens();
    await w.sync();
    expect((await appointments(w))[0]).toMatchObject({ bookingStatus: 'CANCELLED' });
  });

  it('si getEvent falla durante la conciliación, no se cancela por ausencia y el token no avanza', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-1', code, { start: { dateTime: '2027-03-20T16:00:00-06:00' }, end: { dateTime: '2027-03-20T16:30:00-06:00' } }));
    await w.sync();
    const tokenBefore = w.repos.connections.snapshot('adv-1').syncToken;
    cal.remove('ev-1');
    cal.expireSyncTokens();
    w.source.failGetEvent = true;
    expect(await w.sync()).toBe('FAILED');
    expect((await appointments(w))[0]).toMatchObject({ bookingStatus: 'BOOKED' });
    expect(w.repos.connections.snapshot('adv-1').syncToken).toBeNull();
    expect(tokenBefore).not.toBeNull();
    w.source.failGetEvent = false;
    expect(await w.sync()).toBe('COMPLETED');
    expect((await appointments(w))[0]).toMatchObject({ bookingStatus: 'CANCELLED' });
  });

  it('una cita futura que sí aparece en la sincronización completa no se consulta ni se cancela', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-1', code, { start: { dateTime: '2027-03-20T16:00:00-06:00' }, end: { dateTime: '2027-03-20T16:30:00-06:00' } }));
    await w.sync();
    cal.expireSyncTokens();
    await w.sync();
    expect(w.source.getEventCalls).toBe(0);
    expect((await appointments(w))[0]).toMatchObject({ bookingStatus: 'BOOKED' });
  });

  it('AUTH_FAILED: NEEDS_REAUTH sin tocar citas ni tokens; los ciclos siguientes no sincronizan', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', code));
    await w.sync();
    const before = JSON.stringify([await appointments(w), w.repos.bookingTokens.all()]);
    w.source.failOnCall(w.source.calls + 1, 'AUTH_FAILED');
    expect(await w.sync()).toBe('AUTH_FAILED');
    expect(w.repos.connections.snapshot('adv-1').status).toBe('NEEDS_REAUTH');
    expect(JSON.stringify([await appointments(w), w.repos.bookingTokens.all()])).toBe(before);
    const calls = w.source.calls;
    expect(await w.sync()).toBe('SKIPPED');
    expect(w.source.calls).toBe(calls);
  });

  it('TRANSIENT no cambia el estado de la conexión', async () => {
    const w = syncWorld();
    w.source.failOnCall(1, 'TRANSIENT');
    expect(await w.sync()).toBe('TRANSIENT');
    expect(w.repos.connections.snapshot('adv-1').status).toBe('ACTIVE');
  });
});

describe('aislamiento entre asesores', () => {
  it('cada ciclo usa solo su propio calendario y sus propios códigos', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    const reqB = await w.request('user-b', 'adv-2', 'kb');
    const codeB = (await w.issue('tok-b', reqB.id)).code as string;
    w.source.calendar('adv-1').upsert(bookingEvent('ev-a', code));
    w.source.calendar('adv-2').upsert(bookingEvent('ev-b', codeB));
    await w.sync('adv-1');
    await w.sync('adv-2');
    expect((await appointments(w, 'adv-1')).map((a) => a.providerBookingId)).toEqual(['ev-a']);
    expect((await appointments(w, 'adv-2')).map((a) => a.providerBookingId)).toEqual(['ev-b']);
  });

  it('el mismo id de evento en dos asesores son citas distintas', async () => {
    const w = syncWorld();
    w.source.calendar('adv-1').upsert(bookingEvent('mismo-id', ''));
    w.source.calendar('adv-2').upsert(bookingEvent('mismo-id', ''));
    await w.sync('adv-1');
    await w.sync('adv-2');
    expect(await appointments(w, 'adv-1')).toHaveLength(1);
    expect(await appointments(w, 'adv-2')).toHaveLength(1);
  });
});

describe('privacidad del almacén, los reportes y los logs', () => {
  const SENTINELS = ['Invitado Ficticio', 'invitado.ficticio@example.com', '5512345678', 'Cita con cliente ficticio', 'Calle Ficticia', 'asesor@example.com', 'Programada por'];

  it('nada del evento (nombre, correo, teléfono, título, ubicación, descripción) llega al almacén ni a los reportes', async () => {
    const w = syncWorld();
    const { code } = await ready(w);
    const cal = w.source.calendar('adv-1');
    cal.upsert(bookingEvent('ev-1', code));
    cal.upsert(bookingEvent('ev-2', ''));
    cal.upsert(bookingEvent('ev-3', null, { description: 'Comida con mi familia', summary: 'Privado' }));
    await w.sync();
    const dump = JSON.stringify({
      appts: await appointments(w),
      tokens: w.repos.bookingTokens.all(),
      conn: w.repos.connections.snapshot('adv-1'),
      reports: w.reports,
    });
    for (const s of [...SENTINELS, 'Comida con mi familia', 'Privado', code]) expect(dump).not.toContain(s);
  });

  it('un error de procesamiento se reporta por clase, sin mensaje ni datos', async () => {
    const w = syncWorld();
    await ready(w);
    w.source.calendar('adv-1').upsert(bookingEvent('ev-1', ''));
    w.repos.appointments.save = async () => {
      throw new Error('fallo con juan.perez@correo.com');
    };
    await w.sync();
    const report = w.reports.at(-1) as SyncReport;
    expect(report.outcome).toBe('FAILED');
    expect(report.errorClass).toBe('Error');
    expect(JSON.stringify(report)).not.toContain('juan.perez');
    expect(report.counts.errors).toBe(1);
  });
});
